import { expect, test } from "bun:test";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { parse, parseAllDocuments } from "yaml";
import imagePins from "../../deploy/helm/kabiro/image-pins.json";
import { runProcess } from "./command";

const chart = "deploy/helm/kabiro";
const appImg = `registry.example/kabiro@sha256:${"a".repeat(64)}`;
const digestRe = /@sha256:[a-f0-9]{64}$/;
const split = (s: string) => s.trim().split(/\s+/).filter(Boolean);
const set = (s: string) => split(s).flatMap((p) => ["--set", p]);
const setStr = (s: string) => split(s).flatMap((p) => ["--set-string", p]);
const imgArgs = setStr(`image=${appImg}`);
const nativeSpec =
  "substrate.workspaceConfigurationSecret=native-ws substrate.provisionerTokenSecret=native-prov";
const baseVals = set(
  `image=${appImg} publicURL=https://kabiro.example.com forgejoPublicURL=https://git.example.com edge.enabled=false`,
);
const edgeSpec =
  "publicURL=https://kabiro.example.com forgejoPublicURL=https://git.example.com edge.enabled=true";
const acmeSpec =
  "publicURL= forgejoPublicURL= domain=factory.example.com edge.enabled=true tls.mode=acme tls.acme.email=ops@factory.example.com tls.acme.dnsProvider=azuredns tls.acme.credentialsSecret=dns-creds";
const extSec =
  "existingSecrets.credentials=c existingSecrets.objects=o existingSecrets.openbaoTLS=t";
const extPgS3 = [
  ...set("postgres.enabled=false objectStorage.enabled=false"),
  ...setStr(
    "externalDatabase.existingSecret=ext-pg externalObjectStorage.endpoint=https://s3.example.com externalObjectStorage.bucket=kabiro-prod externalObjectStorage.existingSecret=ext-s3",
  ),
];

type Dict = Record<string, string>;
type Doc = Record<string, unknown>;
type Rule = { apiGroups?: string[]; resources?: string[]; verbs?: string[] };
type Peer = { podSelector?: { matchLabels: Dict }; ipBlock?: { cidr: string } };
type RenderOpts = { release?: string; namespace?: string; base?: string[]; cache?: boolean };

const cache = new Map<string, Promise<{ stdout: string; stderr: string; exitCode: number }>>();
const exec = (cmd: string[], input?: string) =>
  runProcess(cmd, input !== undefined ? { input } : {});

function helm(args: string[], addNative = true, useCache = true) {
  const eff = [...args];
  if (eff[0] === "template" && addNative)
    for (const p of split(nativeSpec))
      if (!eff.some((v) => v.startsWith(p.slice(0, p.indexOf("=") + 1)))) eff.push("--set", p);
  const key = JSON.stringify(eff);
  const hit = useCache ? cache.get(key) : undefined;
  if (hit) return hit;
  const run = exec(["helm", ...eff]);
  if (useCache) cache.set(key, run);
  return run;
}

async function render(extra: string | string[] = [], opts: RenderOpts = {}) {
  const ns = opts.namespace ? ["--namespace", opts.namespace] : [];
  const ex = Array.isArray(extra) ? extra : set(extra);
  const res = await helm(
    ["template", opts.release ?? "portable", chart, ...ns, ...(opts.base ?? baseVals), ...ex],
    true,
    opts.cache ?? true,
  );
  if (res.exitCode !== 0) throw new Error(res.stderr);
  return {
    text: res.stdout,
    all: parseAllDocuments(res.stdout).map((d) => {
      if (d.errors.length) throw d.errors[0];
      return d.toJSON() as Doc;
    }),
  };
}

const docs = async (extra: string | string[] = [], opts?: RenderOpts) =>
  (await render(extra, opts)).all;
const at = <T = unknown>(o: unknown, p: string): T =>
  p
    .split(".")
    .reduce<unknown>((c, k) => (c && typeof c === "object" ? (c as Doc)[k] : undefined), o) as T;
const expectAt = (o: unknown, m: Record<string, unknown>) => {
  for (const [k, v] of Object.entries(m)) expect(at(o, k)).toEqual(v);
};
const nameOf = (r: Doc | undefined) => at<string>(r, "metadata.name");
const byKind = (all: Doc[], k: string) => all.filter((r) => r["kind"] === k);
const find = (all: Doc[], k: string, n?: string) =>
  all.find((r) => r["kind"] === k && (!n || nameOf(r) === n));
const podOf = (r: Doc | undefined) =>
  at<Doc | undefined>(
    r,
    r?.["kind"] === "CronJob" ? "spec.jobTemplate.spec.template.spec" : "spec.template.spec",
  );
const initsOf = (r: Doc | undefined) => at<Doc[] | undefined>(podOf(r), "initContainers") ?? [];
const c0 = (r: Doc | undefined) => at<Doc | undefined>(podOf(r), "containers.0");
const b64 = (r: Doc | undefined, k: string) =>
  Buffer.from(at<Dict | undefined>(r, "data")?.[k] ?? "", "base64").toString();
const verifyCert = (leafPem: string, caPem: string, keyPem?: string) => {
  const [ca, leaf] = [new X509Certificate(caPem), new X509Certificate(leafPem)];
  expect(leaf.verify(ca.publicKey)).toBe(true);
  if (keyPem) expect(leaf.checkPrivateKey(createPrivateKey(keyPem))).toBe(true);
  return { ca, leaf };
};
const edgeCfg = (all: Doc[]) => {
  const d = at<Dict>(find(all, "ConfigMap", "portable-edge-config"), "data");
  return { s: parse(d["traefik.yaml"] ?? "") as Doc, d: parse(d["routes.yaml"] ?? "") as Doc };
};

test.concurrent("helm lint and workload security, digest pins, probes, and scheduling", async () => {
  const [lint, all, airgapV, noV] = await Promise.all([
    helm(["lint", chart, ...baseVals, ...set(nativeSpec)], false),
    docs(
      `${edgeSpec} nodeSelector.kabiro\\.dev/pool=ctrl tolerations[0].key=kabiro.dev/pool tolerations[0].operator=Equal tolerations[0].value=ctrl tolerations[0].effect=NoSchedule`,
    ),
    docs("voice.allowModelDownloadEgress=false"),
    docs("voice.enabled=false"),
  ]);
  expect(lint.exitCode).toBe(0);
  const found = all.filter((r) =>
    ["Deployment", "StatefulSet", "Job", "CronJob"].includes(String(r["kind"])),
  );
  expect(found.map(nameOf).sort()).toEqual(
    split(
      "portable portable-edge portable-forgejo portable-objects portable-openbao portable-postgres portable-voice",
    ),
  );
  const [roots, caps]: [string[], string[]] = [[], []];
  for (const w of found) {
    expect(podOf(w)).toMatchObject({
      securityContext: { seccompProfile: { type: "RuntimeDefault" } },
      nodeSelector: { "kubernetes.io/os": "linux", "kabiro.dev/pool": "ctrl" },
      tolerations: [
        { key: "kabiro.dev/pool", operator: "Equal", value: "ctrl", effect: "NoSchedule" },
      ],
    });
    const json = JSON.stringify(w["spec"]);
    for (const bad of split(
      "docker.sock hostPath host.orb.internal host.docker.internal hostNetwork",
    ))
      expect(json).not.toContain(bad);
    for (const c of [...initsOf(w), ...(at<Doc[] | undefined>(podOf(w), "containers") ?? [])]) {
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
    if (!["Job", "CronJob"].includes(String(w["kind"]))) {
      expect(at(c0(w), "livenessProbe")).toBeDefined();
      expect(at(c0(w), "readinessProbe")).toBeDefined();
      expect(at(c0(w), "livenessProbe")).not.toEqual(at(c0(w), "readinessProbe"));
    }
  }
  expect(roots.sort()).toEqual(["portable-openbao/own-data"]);
  expect(new Set(caps)).toEqual(new Set(["CHOWN", "DAC_OVERRIDE", "FOWNER"]));
  for (const s of [...byKind(all, "StatefulSet"), find(all, "Deployment", "portable-voice")])
    expect(at(podOf(s), "automountServiceAccountToken")).toBe(false);

  const vd = find(all, "Deployment", "portable-voice");
  expectAt(c0(vd), {
    image: imagePins.voice,
    resources: {
      requests: { cpu: "100m", memory: "256Mi" },
      limits: { cpu: "4", memory: "1536Mi" },
    },
  });
  expect(at(find(all, "PersistentVolumeClaim", "portable-voice-cache"), "spec.resources")).toEqual({
    requests: { storage: "1Gi" },
  });
  expect(initsOf(vd).map((c) => c["name"])).toEqual(["preload-model"]);

  const airgap = find(airgapV, "Deployment", "portable-voice");
  expect([at(c0(airgap), "image"), initsOf(airgap)]).toEqual([imagePins.voice, []]);
  expect([
    find(noV, "Deployment", "portable-voice"),
    find(noV, "PersistentVolumeClaim", "portable-voice-cache"),
  ]).toEqual([undefined, undefined]);

  const app = find(all, "Deployment", "portable");
  expect([at(app, "spec.strategy"), initsOf(app)]).toEqual([{ type: "Recreate" }, []]);
  expectAt(c0(app), {
    "lifecycle.preStop.exec.command": ["sh", "-c", "rm -f /tmp/kabiro-ready.json && sleep 5"],
    "readinessProbe.periodSeconds": 2,
    "readinessProbe.failureThreshold": 2,
  });
  expect(
    at(podOf(find(all, "StatefulSet", "portable-forgejo")), "securityContext.fsGroupChangePolicy"),
  ).toBe("OnRootMismatch");
  expect(at(vd, "spec.replicas")).toBe(1);
  for (const r of all.filter((d) => d !== app))
    expect(JSON.stringify(r)).not.toContain("podidentity.podcert.ate.dev/identity");

  const creds = find(all, "Secret", "portable-credentials");
  expect(b64(creds, "forgejo-bootstrap-password")).toMatch(/^[a-zA-Z0-9]{64}$/);
  const cfgData = at<Dict>(find(all, "ConfigMap", "portable-config"), "data");
  for (const removed of split("KUBECONFIG KABIRO_KUBERNETES_CONTEXT KABIRO_FORGEJO_POD"))
    expect(cfgData[removed]).toBeUndefined();
  const forgeC0 = c0(find(all, "StatefulSet", "portable-forgejo"));
  expect(at<string[]>(forgeC0, "lifecycle.postStart.exec.command")?.join(" ")).toContain(
    "kabiro-identity-control",
  );
  expect(at<Array<{ name: string }>>(c0(app), "env")?.map((e) => e.name)).toContain(
    "KABIRO_FORGEJO_BOOTSTRAP_PASSWORD",
  );
  expect(at<Array<{ name: string }>>(forgeC0, "env")?.map((e) => e.name)).toContain(
    "FORGEJO_BOOTSTRAP_PASSWORD",
  );

  const baoTls = find(all, "Secret", "portable-openbao-tls");
  const { ca, leaf } = verifyCert(b64(baoTls, "tls.crt"), b64(baoTls, "ca.crt"));
  expect([ca.ca, leaf.ca, leaf.checkIP("127.0.0.1")]).toEqual([true, false, "127.0.0.1"]);
}, 15_000);

test.concurrent("RBAC is least-privilege", async () => {
  const rules = at<Rule[]>(
    find(await docs(edgeSpec, { namespace: "kabiro-proof" }), "Role", "portable"),
    "rules",
  );
  const verbs = (res: string) =>
    rules
      .filter((r) => r.apiGroups?.includes("") && r.resources?.includes(res))
      .flatMap((r) => r.verbs ?? [])
      .sort();
  expect([verbs("pods"), verbs("pods/exec"), verbs("serviceaccounts"), verbs("secrets")]).toEqual([
    [],
    [],
    [],
    ["get", "patch"],
  ]);
  for (const r of rules) {
    expect(r.apiGroups).not.toContain("ate.dev");
    expect(r.apiGroups).not.toContain("*");
    for (const v of split("* list update watch deletecollection escalate impersonate"))
      expect(r.verbs).not.toContain(v);
  }
});

test.concurrent("NetworkPolicies enforce default-deny, component flows, and egress bounds", async () => {
  const byName = (list: Doc[]) => new Map(byKind(list, "NetworkPolicy").map((p) => [nameOf(p), p]));
  const srcs = (p: Doc | undefined) =>
    (at<Array<{ from?: Peer[] }> | undefined>(p, "spec.ingress") ?? [])
      .flatMap((r) => r.from ?? [])
      .map((peer) => peer.podSelector?.matchLabels["app.kubernetes.io/component"]);
  const [baseDocs, airgapDocs, edgeDocs, acmeDocs, offDocs] = await Promise.all([
    docs(),
    docs("voice.allowModelDownloadEgress=false"),
    docs(edgeSpec),
    docs(acmeSpec),
    docs("networkPolicy.enabled=false"),
  ]);
  const pols = byName(baseDocs);
  expect(at(pols.get("portable-default-deny-ingress"), "spec.policyTypes")).toEqual(["Ingress"]);
  for (const [t, exp] of [
    ["kabiro", "forgejo"],
    ["forgejo", "kabiro"],
    ["postgres", "kabiro forgejo"],
    ["openbao", "kabiro openbao"],
    ["objects", "kabiro"],
    ["voice", "kabiro"],
  ] as const)
    expect(srcs(pols.get(`portable-allow-${t}`))).toEqual(split(exp));
  for (const n of ["portable-restrict-backend-egress", "portable-restrict-voice-egress"])
    expect(at(pols.get(n), "spec.policyTypes")).toEqual(["Egress"]);
  expect(at(pols.get("portable-restrict-backend-egress"), "spec.egress")).toEqual([
    {
      ports: [
        { protocol: "UDP", port: 53 },
        { protocol: "TCP", port: 53 },
      ],
    },
  ]);
  for (const [list, pol, allow443] of [
    [baseDocs, "portable-restrict-voice-egress", true],
    [airgapDocs, "portable-restrict-voice-egress", false],
    [edgeDocs, "portable-restrict-edge-egress", false],
    [acmeDocs, "portable-restrict-edge-egress", true],
  ] as const)
    expect(JSON.stringify(byName(list).get(pol)).includes('"port":443')).toBe(allow443);
  expect(byKind(offDocs, "NetworkPolicy")).toHaveLength(0);
}, 15_000);

test.each<[string, boolean, boolean]>([
  ["postgres only", false, true],
  ["objects only", true, false],
  ["both", false, false],
])("NetworkPolicies omit disabled bundled services: %s", async (_label, postgres, objects) => {
  const all = await docs([
    ...set(`postgres.enabled=${postgres} objectStorage.enabled=${objects}`),
    ...setStr(
      "externalDatabase.existingSecret=ext-pg externalObjectStorage.endpoint=https://s3.example.com externalObjectStorage.bucket=kabiro-prod externalObjectStorage.existingSecret=ext-s3",
    ),
  ]);
  expect(Boolean(find(all, "NetworkPolicy", "portable-allow-postgres"))).toBe(postgres);
  expect(Boolean(find(all, "NetworkPolicy", "portable-allow-objects"))).toBe(objects);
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
])("SSH NetworkPolicy: %s", async (_l, spec, expected) => {
  const pol = find(await docs(spec), "NetworkPolicy", "portable-allow-kabiro-ssh");
  if (!expected) expect(pol).toBeUndefined();
  else
    expect(at(pol, "spec.ingress")).toEqual([
      { from: expected, ports: [{ protocol: "TCP", port: 2222 }] },
    ]);
});

test.concurrent("Built-in Edge supports local CA, ACME DNS-01, operator secret, and Actor TLS", async () => {
  const [le, acme, op, actor, host] = await Promise.all([
    docs(edgeSpec, { namespace: "kabiro-proof" }),
    docs([...imgArgs, ...set(acmeSpec)], { namespace: "kabiro-prod", base: [] }),
    docs(`${edgeSpec} tls.mode=secret tls.secretName=enterprise-cert`),
    docs([...imgArgs, ...set(`domain=kabiro.localhost tls.mode=local ${nativeSpec}`)], {
      namespace: "default",
      base: [],
    }),
    docs(`${edgeSpec} edge.hostPorts=true ssh.port=2200`),
  ]);
  const [root, leaf] = [
    find(le, "Secret", "portable-ingress-ca"),
    find(le, "Secret", "portable-ingress-tls"),
  ];
  expect([
    at<Dict>(root, "metadata.annotations")["helm.sh/resource-policy"],
    at<Dict>(leaf, "metadata.annotations")["helm.sh/resource-policy"],
  ]).toEqual(["keep", "keep"]);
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
  expect(at(c0(find(le, "Deployment", "portable-edge")), "image")).toBe(imagePins.edge);
  const cfg = edgeCfg(le);
  expectAt(cfg.s, {
    "entryPoints.web.http.redirections.entryPoint.to": ":443",
    "entryPoints.websecure.address": ":8443",
    "entryPoints.ssh.address": ":2222",
  });
  const hostEdge = find(host, "Deployment", "portable-edge");
  const ssh = at<Doc[]>(c0(hostEdge), "ports").find((port) => port["name"] === "ssh");
  expect(ssh).toMatchObject({ containerPort: 2222, hostPort: 2200 });
  expect(at(edgeCfg(host).d, "tcp.services.ssh.loadBalancer.servers.0.address")).toBe(
    "portable-ssh.default.svc:2200",
  );
  expect(at(find(host, "Service", "portable-edge"), "spec.ports.2.port")).toBe(2200);
  expectAt(cfg.d, {
    "http.routers.kabiro.middlewares": ["compress"],
    "http.routers.forgejo.middlewares": ["compress"],
    "tcp.services.ssh.loadBalancer.servers.0.address": "portable-ssh.kabiro-proof.svc:2222",
    "tls.certificates.0.certFile": "/run/traefik/tls/tls.crt",
  });
  expect(at(cfg.d, "http.routers.kabiro.rule")).toContain("kabiro.example.com");

  expect(find(acme, "Secret", "portable-ingress-tls")).toBeUndefined();
  expect(find(acme, "PersistentVolumeClaim", "portable-edge-acme")).toBeDefined();
  const ac = edgeCfg(acme);
  expect(at(ac.s, "certificatesResolvers.letsencrypt.acme.dnsChallenge.provider")).toBe("azuredns");
  expect(at(ac.d, "http.routers.kabiro.tls.certResolver")).toBe("letsencrypt");

  expect(find(op, "Secret", "portable-ingress-tls")).toBeUndefined();
  const tlsVol = (at<Doc[]>(podOf(find(op, "Deployment", "portable-edge")), "volumes") ?? []).find(
    (v) => v["name"] === "tls",
  );
  expect(at(tlsVol, "secret.secretName")).toBe("enterprise-cert");

  const aSec = find(actor, "Secret", "portable-actor-edge-tls");
  expect(aSec?.["immutable"]).toBe(true);
  expect(verifyCert(b64(aSec, "tls.crt"), b64(aSec, "ca.crt")).leaf.subjectAltName).toContain(
    "DNS:portable-edge.default.svc.cluster.local",
  );
  expect(find(actor, "Service", "portable-git-edge")).toBeDefined();
}, 15_000);

test.each<[string, string | string[]]>([
  ["bundled edge ACME + voice + policies", acmeSpec],
  [
    "external PG/S3 + operator secrets + hostPorts + airgapped voice",
    [
      ...extPgS3,
      ...set(
        `${edgeSpec} ${extSec} tls.mode=secret tls.secretName=mkcert edge.serviceType=ClusterIP edge.hostPorts=true voice.allowModelDownloadEgress=false`,
      ),
    ],
  ],
])(
  "kubeconform validates %s",
  async (_n, extra) => {
    const res = await exec(
      split("kubeconform -strict -summary -ignore-missing-schemas -kubernetes-version 1.35.0"),
      (await render(extra)).text,
    );
    expect([res.exitCode, `${res.stdout}${res.stderr}`.includes("Invalid: 0, Errors: 0")]).toEqual([
      0,
      true,
    ]);
  },
  60_000,
);

test.concurrent.each<[string, string | string[], string]>([
  ["no wsConfig", "noNative:", "substrate.workspaceConfigurationSecret"],
  [
    "no provSecret",
    "noNative:substrate.workspaceConfigurationSecret=ws",
    "substrate.provisionerTokenSecret",
  ],
  ["offline upgrade", ["--is-upgrade"], "retained Kabiro credentials are missing"],
  ["no publicURL", `raw:image=${appImg}`, "publicURL"],
  ["HTTP publicURL", "publicURL=http://kabiro.example.com", "HTTPS"],
  ["IP publicURL", "publicURL=https://127.0.0.1:58000", "DNS hostname"],
  ["empty image", "str:image=", "image is required"],
  ["unpinned image", "str:image=registry.example/kabiro:latest", "@sha256 digest"],
  ["bad auth.sessionDays", "auth.sessionDays=31", "auth.sessionDays"],
  ["partial auth.oidc", "auth.oidc.issuer=https://idp.example.com", "auth.oidc requires"],
  ["old Kubernetes", ["--kube-version", "1.34.0"], "kubeVersion"],
  ["unpinned edge", "edge:edge.image=reg/edge:latest", "edge.image pinned by @sha256 digest"],
  [
    "unpinned voice",
    [...set(edgeSpec), ...setStr("voice.image=reg/voice:latest")],
    "@sha256 digest",
  ],
  ["bad voice.model", "str:voice.model=../bad.gguf", "voice.model"],
  ["multiple voice replicas", "voice.replicas=2", "voice.replicas must not exceed 1"],
  ["non-gguf voice.model", "str:voice.model=model.bin", "voice.model"],
  ["bad domain", `raw:image=${appImg} domain=https://bad.example`, "domain"],
  ["bad tls.mode", "edge:tls.mode=bogus", "tls.mode"],
  ["acme no email", "edge:tls.mode=acme tls.acme.dnsProvider=azuredns", "tls.acme.email"],
  ["acme no prov", "edge:tls.mode=acme tls.acme.email=a@b.com", "tls.acme.dnsProvider"],
  ["secret no name", "edge:tls.mode=secret", "tls.secretName"],
  ["colliding hosts", "edge:publicURL=https://git.example.com:444", "distinct Kabiro and Forgejo"],
  ["bad gitOrigins", "str:gitAllowedOrigins[0]=http://git.example.com", "gitAllowedOrigins"],
])("chart rejects %s", async (_l, spec, expected) => {
  const m = typeof spec === "string" ? spec.match(/^(edge|str|raw|noNative):(.*)$/) : null;
  const [mode, body] = m ? [m[1] ?? "", m[2] ?? ""] : ["", spec];
  const extra = Array.isArray(body) ? body : mode === "str" ? setStr(body) : set(body);
  const res = await helm(
    [
      "template",
      "portable",
      chart,
      ...(mode === "raw" ? [] : baseVals),
      ...(mode === "noNative" ? [] : set(nativeSpec)),
      ...(mode === "edge" ? set(edgeSpec) : []),
      ...extra,
    ],
    false,
  );
  expect(res.exitCode).not.toBe(0);
  expect(res.stderr).toContain(expected);
});

test.each<[string, string, string, string]>([
  [
    "Forgejo credentials",
    "StatefulSet",
    "portable-forgejo",
    "existingSecrets.credentials=operator-creds",
  ],
  ["registry CA", "Deployment", "portable", "registryCASecret=operator-ca"],
  [
    "OIDC client secret",
    "Deployment",
    "portable",
    "auth.oidc.issuer=https://idp.example.com auth.oidc.clientId=kabiro auth.oidc.domain=example.com auth.oidc.existingSecret=operator-oidc",
  ],
  [
    "Substrate provisioner",
    "Deployment",
    "portable",
    "substrate.provisionerTokenSecret=operator-prov",
  ],
  ["external database", "Deployment", "portable", "externalDatabase.existingSecret=operator-db"],
  [
    "external object storage",
    "Deployment",
    "portable",
    "externalObjectStorage.existingSecret=operator-s3",
  ],
  [
    "Edge DNS credentials",
    "Deployment",
    "portable-edge",
    `${acmeSpec} tls.acme.credentialsSecret=operator-dns`,
  ],
  [
    "Edge TLS",
    "Deployment",
    "portable-edge",
    `${edgeSpec} tls.mode=secret tls.secretName=operator-tls`,
  ],
])("operator Secret checksum tracks %s and offline revision", async (_label, kind, name, extra) => {
  const [first, rotated, renamed] = await Promise.all([
    docs(`${extra} existingSecrets.revision=1`),
    docs(`${extra} existingSecrets.revision=2`),
    docs(`${extra.replaceAll("operator-", "rotated-")} existingSecrets.revision=1`),
  ]);
  const checksum = (all: Doc[]) =>
    at<Dict>(find(all, kind, name), "spec.template.metadata.annotations")[
      "checksum/existing-secrets"
    ];
  expect(checksum(first)).toMatch(/^[a-f0-9]{64}$/);
  expect(checksum(rotated)).not.toBe(checksum(first));
  expect(checksum(renamed)).not.toBe(checksum(first));
});

test.concurrent("external services, existingSecrets, and OIDC auth configuration", async () => {
  const [extAll, owned, oidc] = await Promise.all([
    docs(extPgS3),
    docs(`${extSec} existingSecrets.revision=7`),
    docs(
      "auth.sessionDays=14 auth.oidc.issuer=https://idp.example.com auth.oidc.clientId=kabiro-app auth.oidc.domain=example.com auth.oidc.existingSecret=oidc-secret auth.oidc.clientSecretKey=secret",
    ),
  ]);
  expect([
    find(extAll, "StatefulSet", "portable-postgres"),
    find(extAll, "StatefulSet", "portable-objects"),
  ]).toEqual([undefined, undefined]);
  expect(byKind(owned, "Secret").map(nameOf)).toEqual(["portable-bootstrap-state"]);
  expect(
    at<Dict>(find(owned, "Deployment", "portable"), "spec.template.metadata.annotations")[
      "checksum/existing-secrets"
    ],
  ).toMatch(/^[a-f0-9]{64}$/);
  expect(at<Dict>(find(oidc, "ConfigMap", "portable-config"), "data")).toMatchObject({
    NODE_ENV: "production",
    KABIRO_SESSION_DAYS: "14",
    KABIRO_OIDC_ISSUER: "https://idp.example.com",
    KABIRO_OIDC_CLIENT_ID: "kabiro-app",
    KABIRO_OIDC_DOMAIN: "example.com",
  });
  expect(
    at<Array<{ name: string; valueFrom?: unknown }>>(
      c0(find(oidc, "Deployment", "portable")),
      "env",
    )?.find((e) => e.name === "KABIRO_OIDC_CLIENT_SECRET"),
  ).toEqual({
    name: "KABIRO_OIDC_CLIENT_SECRET",
    valueFrom: { secretKeyRef: { name: "oidc-secret", key: "secret" } },
  });
  expect(find(oidc, "Deployment", "portable-edge")).toBeUndefined();
}, 15_000);
