import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import {
  overlaySubstrateEgress,
  parseEnvoy,
  verifySubstrateLiveClusters,
} from "./substrate-egress";
import {
  flags,
  pins,
  planSubstrateRouterAdmission,
  renderSubstrateProfile,
  verifyNightly,
} from "./substrate-profile";
import { applySubstrateEgress, upstreamEgress } from "./substrate-profile-command";

const input = {
  architecture: "amd64",
  namespace: "profile-proof",
  pool: "profile-worker",
  node: "profile-node",
  workerImage: `registry.example/worker@sha256:${"a".repeat(64)}`,
  workloadImage: `registry.example/workload@sha256:${"b".repeat(64)}`,
  template: "profile-workload",
  command: ["sleep", "infinity"],
};
const nativeID = "spiffe://cluster.local/ns/ate-system/sa/atenet-client";
const kabiroID = "spiffe://cluster.local/ns/kabiro-proof/sa/portable";
const allowFlag = "--ingress-allowed-spiffe-ids";
const admit = (d: unknown, ns = "kabiro-proof", sa = "portable") =>
  planSubstrateRouterAdmission(d, ns, sa);
const overlay = overlaySubstrateEgress;
const verifyLive = verifySubstrateLiveClusters;

function routerFx() {
  return {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: {
      namespace: "ate-system",
      name: "atenet-router",
      uid: "original-router-uid",
      resourceVersion: "42",
      annotations: { "operator.example/retained": "unchanged" },
    },
    spec: {
      replicas: 2,
      template: {
        spec: {
          volumes: [{ name: "podidentity", projected: { sources: [] } }],
          containers: [
            { name: "envoy", args: ["--config-path=/etc/envoy/envoy.yaml"] },
            {
              name: "atenet-router",
              args: [
                "router",
                "--mode=ingress",
                "--envoy-cert-path=/run/servicedns.podcert.ate.dev/credential-bundle.pem",
                "--ingress-client-ca-file=/run/podidentity.podcert.ate.dev/trust-bundle.pem",
                `${allowFlag}=${nativeID}`,
              ],
            },
          ],
        },
      },
    },
  };
}

test("Substrate Router admission plan appends native flag, applies via kubectl --local, and validates inputs", () => {
  const dep = routerFx();
  const before = structuredClone(dep);
  const origArgs = before.spec.template.spec.containers[1]?.args ?? [];
  const plan = admit(dep);
  const p = "/spec/template/spec/containers/1";
  expect(plan).toEqual({
    spiffeID: kabiroID,
    allowedSPIFFEIDs: [nativeID],
    patch: [
      { op: "test", path: "/metadata/uid", value: "original-router-uid" },
      { op: "test", path: "/metadata/resourceVersion", value: "42" },
      { op: "test", path: `${p}/name`, value: "atenet-router" },
      { op: "test", path: `${p}/args`, value: origArgs },
      { op: "add", path: `${p}/args/-`, value: `${allowFlag}=${kabiroID}` },
    ],
  });
  expect(dep).toEqual(before);

  const apply = (v: unknown) =>
    Bun.spawnSync(
      [
        "kubectl",
        "patch",
        "--local",
        "--type=json",
        "-f",
        "-",
        "-p",
        JSON.stringify(plan.patch),
        "-o",
        "json",
      ],
      {
        stdin: Buffer.from(JSON.stringify(v)),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
  const res = apply(dep);
  expect(res.exitCode, res.stderr.toString()).toBe(0);
  const exp = structuredClone(dep);
  exp.spec.template.spec.containers[1]?.args.push(`${allowFlag}=${kabiroID}`);
  const admitted = JSON.parse(res.stdout.toString());
  expect(admitted).toEqual(exp);
  expect(admit(admitted).patch).toEqual([]);
  for (const md of [
    { ...dep.metadata, uid: "replacement-router" },
    { ...dep.metadata, resourceVersion: "43" },
  ])
    expect(apply({ ...dep, metadata: md }).exitCode).not.toBe(0);
  const changed = structuredClone(dep);
  changed.spec.template.spec.containers.reverse();
  expect(apply(changed).exitCode).not.toBe(0);
  changed.spec.template.spec.containers.reverse();
  changed.spec.template.spec.containers[1]?.args.push("--log-level=debug");
  expect(apply(changed).exitCode).not.toBe(0);

  // Comma/repeated/split/empty allowlists.
  const dep2 = routerFx();
  const args = dep2.spec.template.spec.containers[1]?.args;
  if (!args) throw new Error("fixture");
  const other = "spiffe://cluster.local/ns/operations/sa/other.client";
  args.push(allowFlag, `${other},${kabiroID}-other`);
  const before2 = structuredClone(dep2);
  const plan2 = admit(dep2);
  expect(plan2.allowedSPIFFEIDs).toEqual([nativeID, other, `${kabiroID}-other`]);
  expect(plan2.patch.at(-1)?.value).toBe(`${allowFlag}=${kabiroID}`);
  expect(dep2).toEqual(before2);
  args.push(`${allowFlag}=${kabiroID}`);
  expect(admit(dep2).patch).toEqual([]);

  const deny = routerFx();
  deny.spec.template.spec.containers[1]?.args.pop();
  for (const existing of [[], [`${allowFlag}=`]]) {
    const cur = structuredClone(deny);
    cur.spec.template.spec.containers[1]?.args.push(...existing);
    const pr = admit(cur, "x", "kabiro.client");
    expect(pr.allowedSPIFFEIDs).toEqual([]);
    expect(pr.patch.at(-1)?.value).toBe(
      `${allowFlag}=spiffe://cluster.local/ns/x/sa/kabiro.client`,
    );
  }
  expect(admit(routerFx()).patch).toHaveLength(5);

  const badIds: Array<[string, string]> = [
    ["", "kabiro"],
    ["kabiro", ""],
    ["*", "kabiro"],
    ["kabiro", "*"],
    ["kabiro/ns/other", "kabiro"],
    ["kabiro", "kabiro?query"],
    ["Kabiro", "kabiro"],
    ["kabiro", "../atenet-client"],
    ["kabiro", "a".repeat(64)],
    ["a".repeat(64), "kabiro"],
  ];
  for (const [ns, sa] of badIds) expect(() => admit(routerFx(), ns, sa)).toThrow();
  for (const md of [
    { uid: undefined },
    { resourceVersion: undefined },
    { uid: "" },
    { name: "other-router" },
    { namespace: "other-installation" },
  ])
    expect(() => admit({ ...routerFx(), metadata: { ...routerFx().metadata, ...md } })).toThrow();
  const badArgv: Array<(a: string[]) => string[]> = [
    (a) => a.slice(1),
    (a) => [...a, "--"],
    (a) => [...a, "--mode=egress"],
    (a) => [...a, "--atenet-dataplane=agentgateway"],
    (a) => a.filter((x) => !x.startsWith("--ingress-client-ca-file=")),
    (a) => [...a, "--ingress-client-ca-file=/untrusted.pem"],
    (a) => [...a, "--envoy-cert-path="],
    (a) => [...a, `${allowFlag}=*`],
    (a) => [...a, `${allowFlag}=spiffe://cluster.local/ns/*/sa/*`],
    (a) => [...a, `${allowFlag}=${kabiroID}/`],
    (a) => [...a, `${allowFlag}=${nativeID},`],
    (a) => [...a, allowFlag],
  ];
  for (const ch of badArgv) {
    const d = routerFx();
    const r = d.spec.template.spec.containers[1];
    if (!r) throw new Error("fixture");
    r.args = ch(r.args);
    expect(() => admit(d)).toThrow();
  }
  const missing = routerFx();
  missing.spec.template.spec.containers.pop();
  const dup = routerFx();
  const r1 = dup.spec.template.spec.containers[1];
  if (r1) dup.spec.template.spec.containers.push({ ...r1 });
  for (const d of [missing, dup]) expect(() => admit(d)).toThrow("exactly one");
});

function envoyFx(aliased = false) {
  const dns = aliased
    ? {
        name: "egress_dns_cache",
        dns_lookup_family: "ALL",
        resolved_address_filter: { ranges: [{ address_prefix: "127.0.0.0", prefix_len: 8 }] },
      }
    : { name: "egress_dns_cache", dns_lookup_family: "ALL" };
  const reply = { mappers: [{ status_code: 403 }] };
  const mkC = (name: string) => ({
    name,
    cluster_type: {
      name: "envoy.clusters.dynamic_forward_proxy",
      typed_config: {
        "@type":
          "type.googleapis.com/envoy.extensions.clusters.dynamic_forward_proxy.v3.ClusterConfig",
        dns_cache_config: dns,
      },
    },
    typed_extension_protocol_options: {
      "envoy.extensions.upstreams.http.v3.HttpProtocolOptions": {
        "@type": "type.googleapis.com/envoy.extensions.upstreams.http.v3.HttpProtocolOptions",
        upstream_http_protocol_options: { auto_sni: true, auto_san_validation: true },
        auto_config: { http_protocol_options: {}, http2_protocol_options: {} },
      },
    },
    transport_socket: {
      name: "envoy.transport_sockets.tls",
      typed_config: {
        "@type": "type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.UpstreamTlsContext",
        common_tls_context: {
          validation_context: { trusted_ca: { filename: "/etc/ssl/certs/ca-certificates.crt" } },
        },
      },
    },
  });
  const expected = {
    static_resources: {
      clusters: [mkC("egress_forward_proxy"), mkC("egress_forward_proxy_grpc")],
      listeners: Array.from({ length: 5 }, (_, i) =>
        aliased
          ? {
              name: `listener-${i}`,
              dns_cache_config: dns,
              ...(i < 2 ? { local_reply_config: reply } : {}),
            }
          : { name: `listener-${i}`, dns_lookup_family: "ALL" },
      ),
      policy: { module: "envoy_substrate_egress_policy", enabled: true },
    },
  };
  const map = {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: {
      name: "atenet-egress",
      namespace: "ate-system",
      uid: "unchanged-uid",
      resourceVersion: "42",
    },
    data: { "envoy.yaml": stringify(expected), "sds-cert.yaml": "unaltered SDS projection" },
  };
  return { map, expected };
}

function wantedOverlay(expected: Record<string, unknown>) {
  const w = JSON.parse(
    JSON.stringify(expected).replaceAll(
      '"dns_lookup_family":"ALL"',
      '"dns_lookup_family":"V4_ONLY"',
    ),
  );
  for (const c of w.static_resources.clusters) c.transport_socket.typed_config.max_session_keys = 0;
  return w;
}

const unsafeAliases = [
  ["unresolved alias", "value: *missing\n", /Unresolved alias/],
  ["mapping cycle", "value: &cycle {self: *cycle}\n", /circular|cyclic/i],
  ["sequence cycle", "value: &cycle [*cycle]\n", /circular|cyclic/i],
  [
    "indirect cycle",
    "value: &outer {inner: &inner {parent: *outer}, again: *inner}\n",
    /circular|cyclic/i,
  ],
  [
    "too many refs",
    `value: &value scalar\nreferences: [${Array(100).fill("*value").join(", ")}]\n`,
    /Excessive alias count/,
  ],
  [
    "exponential graph",
    `a: &a [scalar, scalar]\nb: &b [${Array(10).fill("*a").join(", ")}]\nc: [${Array(10).fill("*b").join(", ")}]\n`,
    /Excessive alias count/,
  ],
  ["duplicate key", "value: &value scalar\nvalue: *value\n", /Invalid.*YAML/],
] as const;

test("Substrate bounded manifest aliases and upstream git/ConfigMap checks", async () => {
  const cache = { name: "egress_dns_cache", dns_lookup_family: "ALL" };
  expect(
    parseEnvoy("first: &c {name: egress_dns_cache, dns_lookup_family: ALL}\nsecond: *c\n"),
  ).toEqual({ first: cache, second: cache });
  expect(
    parseEnvoy(`value: &v scalar\nreferences: [${Array(99).fill("*v").join(", ")}]\n`),
  ).toEqual({ value: "scalar", references: Array(99).fill("scalar") });
  for (const [, text, err] of unsafeAliases) expect(() => parseEnvoy(text)).toThrow(err);

  const dir = await mkdtemp(join(tmpdir(), "kabiro-substrate-aliases-"));
  let head = pins.substrate.commit,
    dirty = "";
  const sp = spyOn(Bun, "spawn").mockImplementation((...args: unknown[]) => {
    const cmd = args[0] as string[];
    expect(cmd.slice(0, 3)).toEqual(["git", "-C", dir]);
    expect(["rev-parse", "status"]).toContain(cmd[3] ?? "");
    return {
      stdout: new Response(cmd[3] === "rev-parse" ? `${head}\n` : dirty).body,
      stderr: new Response("").body,
      exited: Promise.resolve(0),
    } as ReturnType<typeof Bun.spawn>;
  });
  try {
    await mkdir(join(dir, "manifests/ate-install"), { recursive: true });
    const path = join(dir, "manifests/ate-install/atenet-egress.yaml");
    const { map } = envoyFx(true);
    const manifest = `${stringify(map)}\n---\nkind: Deployment\nmetadata: &m {name: atenet-egress}\nspec: {metadata: *m}\n`;
    await writeFile(path, manifest);
    expect(await upstreamEgress(dir)).toEqual(map.data);

    head = "0".repeat(40);
    await expect(upstreamEgress(dir)).rejects.toThrow("Wrong Substrate source commit");
    head = pins.substrate.commit;
    dirty = " M manifests/ate-install/atenet-egress.yaml\n";
    await expect(upstreamEgress(dir)).rejects.toThrow("tracked changes");
    dirty = "";
    for (const [, text, err] of unsafeAliases) {
      await writeFile(path, `${manifest}\n---\n${text}`);
      await expect(upstreamEgress(dir)).rejects.toThrow(err);
    }
    for (const bad of [
      `${manifest}\n---\n${stringify(map)}`,
      manifest.replace("name: atenet-egress", "name: wrong-map"),
    ]) {
      await writeFile(path, bad);
      await expect(upstreamEgress(dir)).rejects.toThrow("Unexpected upstream egress");
    }
  } finally {
    sp.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Substrate concrete profile patches, amd64/arm64 manifests, inputs, pins and CLI render", async () => {
  const ready = { httpGet: { path: "/ready", port: "envoy-metrics" } };
  for (const [file, kind, name, ctr] of [
    [
      "atelet-health-patch.yaml",
      "DaemonSet",
      "atelet",
      {
        name: "atelet",
        readinessProbe: {
          httpGet: { path: "/readyz", port: "health" },
          periodSeconds: 2,
          timeoutSeconds: 5,
          failureThreshold: 3,
        },
        livenessProbe: {
          httpGet: { path: "/healthz", port: "health" },
          periodSeconds: 10,
          timeoutSeconds: 10,
          failureThreshold: 6,
        },
      },
    ],
    [
      "api-resources-patch.yaml",
      "Deployment",
      "ate-api-server",
      { name: "ate-api-server", resources: { requests: { cpu: "50m", memory: "128Mi" } } },
    ],
    [
      "router-health-patch.yaml",
      "Deployment",
      "atenet-router",
      {
        name: "envoy",
        startupProbe: { ...ready, periodSeconds: 5, timeoutSeconds: 5, failureThreshold: 36 },
        livenessProbe: { ...ready, periodSeconds: 10, timeoutSeconds: 5, failureThreshold: 6 },
      },
    ],
  ] as const) {
    const actual = parse(
      await readFile(new URL(`../../deploy/substrate/${file}`, import.meta.url), "utf8"),
    );
    expect(actual).toEqual({
      apiVersion: "apps/v1",
      kind,
      metadata: { name },
      spec: { template: { spec: { containers: [ctr] } } },
    });
  }

  const p = renderSubstrateProfile(input);
  expect(p).toEqual(renderSubstrateProfile(input));
  expect(p.sandboxConfig.spec.defaultVersion).toBe("nightly-20261109-975fb172241c");
  expect(p.sandboxConfig.metadata).toEqual({ name: pins.gvisor.version });
  expect(p.sandboxConfig.spec.versions[0]?.assets.amd64.gvisor).toEqual({
    url: "gs://gvisor/releases/nightly/2026-11-09/x86_64/gvisor.tar.zstd",
    sha256: "1d9120e4aa42ff7d9653f3f265219b68bd1674a23cee389c6a935ce7357ba9b5",
  });
  expect(p.workerPool.spec.replicas).toBe(1);
  expect(p.workerPool.spec.template.nodeSelector).toEqual({
    "kubernetes.io/hostname": input.node,
    "kubernetes.io/os": "linux",
    "kubernetes.io/arch": "amd64",
  });
  expect(p.actorTemplate.workerSelector.matchLabels).toEqual(p.workerPool.metadata.labels);
  expect(p.actorTemplate.snapshotConfig.preferredFidelity).toBe("SNAPSHOT_FIDELITY_MEMORY");
  const c0 = p.actorTemplate.containers[0];
  expect(c0?.image).toBe(input.workloadImage);
  expect(c0?.securityContext).toEqual({ capabilities: { drop: ["ALL"] } });
  expect(c0?.command).toEqual(input.command);
  expect(c0).not.toHaveProperty("wakeupProbe");
  expect(c0?.volumeMounts).toEqual([{ name: "trust", mountPath: "/run/ate/egress-trust-bundle" }]);
  expect(c0?.env).toEqual(
    "SSL_CERT_FILE GIT_SSL_CAINFO NODE_EXTRA_CA_CERTS REQUESTS_CA_BUNDLE CURL_CA_BUNDLE"
      .split(" ")
      .map((name) => ({ name, value: "/run/ate/egress-trust-bundle/trust-bundle.pem" })),
  );
  expect(p.actorTemplate.volumes).toHaveLength(1);
  expect(p.actorTemplate.volumes[0]?.systemInfo?.dataSources[0]?.trustBundle.names).toEqual([
    "egress-mitm.ate.dev",
    "system-roots.ate.dev",
  ]);
  expect(JSON.stringify(p)).not.toMatch(
    /\/var\/run\/docker\.sock|hostPath|rootless|kabiro-rootless|HTTP_PROXY|HTTPS_PROXY/,
  );
  expect(JSON.stringify(p.actorTemplate)).not.toMatch(
    /podidentity|substrate-control|substrate-provisioner|credential-bundle|atenet-client/,
  );

  const arm = renderSubstrateProfile({ ...input, architecture: "arm64" });
  expect(arm.sandboxConfig.spec.versions[0]?.assets.arm64.gvisor).toEqual({
    url: "gs://gvisor/releases/nightly/2026-11-09/aarch64/gvisor.tar.zstd",
    sha256: "92bfb81fecb71248a2ccebe78652cc0219c33c8fd62b708666c66c1bbac3c22d",
  });
  expect(arm.sandboxConfig.spec.versions[0]?.assets.amd64.gvisor.sha256).toBe(
    "1d9120e4aa42ff7d9653f3f265219b68bd1674a23cee389c6a935ce7357ba9b5",
  );
  expect(arm.workerPool.spec.template.nodeSelector["kubernetes.io/arch"]).toBe("arm64");

  const cmd = ["/usr/local/bin/project", "--message", "two words", "$NOT_EXPANDED"];
  expect(
    renderSubstrateProfile({ ...input, command: cmd }).actorTemplate.containers[0]?.command,
  ).toEqual(cmd);
  expect(
    renderSubstrateProfile({ ...input, namespace: "x", node: "a.b" }).workerPool.metadata.namespace,
  ).toBe("x");

  for (const bad of [
    { workerImage: "worker:latest" },
    { workloadImage: "workload:latest" },
    { namespace: "default/escape" },
    { node: "-wrong" },
    { node: "invalid..hostname" },
    { command: [] },
    { privileged: true },
    { architecture: "riscv64" },
    { architecture: undefined },
  ])
    expect(() => renderSubstrateProfile({ ...input, ...bad })).toThrow();

  expect([pins.substrate.release, pins.substrate.commit, pins.gvisor.commit]).toEqual([
    "v1.0.1",
    "20778a6dbb01f13024642851bb592bf67c9fec05",
    "975fb172241c7946a9f67b4f52e0349d9240589a",
  ]);
  expect(pins.gvisor.architectures.amd64.sha512).toBe(
    "02fb9b8b49fc2bdcb7ff9f2a8a4159219f416c0f670ffc54c401651e53081454d3fbce54d7783bd2c3d1bf246fd677d9ec04934e3c3f64605050b26dd433b114",
  );
  expect(pins.gvisor.architectures.amd64.runscSha256).toBe(
    "4b2be59adc0da986d3dbb2e081bbf73e986e943fe9c4fa1b1433c72fb18100f0",
  );
  for (const arch of ["amd64", "arm64"] as const)
    expect(() => verifyNightly(new Uint8Array([0]), arch)).toThrow("checksums");
  const worker = await readFile(
    new URL("../../deploy/substrate/Worker.Dockerfile", import.meta.url),
    "utf8",
  );
  expect(worker).toContain(`FROM ${pins.substrate.workerImage}\n`);
  expect(worker.match(/^COPY /gm)).toHaveLength(1);
  expect(worker).not.toContain("RUN ");
  expect(
    await Bun.file(new URL("../../deploy/substrate/rootless/Dockerfile", import.meta.url)).exists(),
  ).toBe(false);
  expect(flags.globalFlags).toEqual([
    "-log-format",
    "json",
    "--alsologtostderr",
    "--tar-timestamp-resolution=nanoseconds",
  ]);
  expect(flags.commands.restore.subcommandFlags).toEqual(["-background", "-detach"]);

  const dir = await mkdtemp(join(tmpdir(), "kabiro-substrate-profile-"));
  try {
    const inPath = join(dir, "input.json");
    await writeFile(inPath, JSON.stringify(input));
    const script = new URL("./substrate-profile-command.ts", import.meta.url).pathname;
    const run = async () => {
      const ch = Bun.spawn([process.execPath, "--no-env-file", script, "render", inPath, dir], {
        stdout: "pipe",
        stderr: "pipe",
      });
      await new Response(ch.stderr).text();
      return ch.exited;
    };
    expect(await run()).toBe(0);
    const before = await readFile(join(dir, "actorTemplate.json"), "utf8");
    expect(await run()).toBe(0);
    expect(await readFile(join(dir, "actorTemplate.json"), "utf8")).toBe(before);
    await writeFile(join(dir, "sandboxConfig.json"), "user-owned output\n");
    expect(await run()).not.toBe(0);
    expect(await readFile(join(dir, "sandboxConfig.json"), "utf8")).toBe("user-owned output\n");
    await unlink(join(dir, "sandboxConfig.json"));
    await symlink(join(dir, "actorTemplate.json"), join(dir, "sandboxConfig.json"));
    expect(await run()).not.toBe(0);
    expect(await readFile(join(dir, "actorTemplate.json"), "utf8")).toBe(before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Substrate Envoy overlay handles plain/aliased configs, rejects drift/bad live dumps, drives operator", async () => {
  for (const aliased of [false, true]) {
    const { map, expected } = envoyFx(aliased);
    if (aliased) expect(map.data["envoy.yaml"]).toMatch(/\*a\d/);
    const before = structuredClone(map);
    const once = overlay(map, expected);
    expect(map).toEqual(before);
    expect((once as typeof map).metadata).toEqual(map.metadata);
    expect(once.data["sds-cert.yaml"]).toBe(map.data["sds-cert.yaml"]);
    expect(overlay(once, expected)).toEqual(once);
    expect(overlay(structuredClone(map), expected)).toEqual(once);
    const patched = parseEnvoy(once.data["envoy.yaml"] ?? "");
    const wanted = wantedOverlay(expected);
    expect(patched).toEqual(wanted);
    if (!aliased) {
      expect(JSON.stringify(expected)).not.toContain("max_session_keys");
      expect(JSON.stringify(patched).match(/"max_session_keys":0/g)).toHaveLength(2);
      expect(JSON.stringify(patched).match(/"dns_lookup_family":"V4_ONLY"/g)).toHaveLength(7);
    } else {
      expect(
        verifyLive(
          { configs: wanted.static_resources.clusters.map((cluster: unknown) => ({ cluster })) },
          expected,
        ),
      ).toEqual(["egress_forward_proxy", "egress_forward_proxy_grpc"]);
      const weak = structuredClone(wanted);
      delete weak.static_resources.listeners[0].dns_cache_config.resolved_address_filter;
      expect(() =>
        overlay({ ...map, data: { ...map.data, "envoy.yaml": stringify(weak) } }, expected),
      ).toThrow("drift");
    }
  }

  const drifts: Array<(t: string) => string> = [
    (t) => t.replace("egress_forward_proxy_grpc", "not-the-cluster"),
    (t) => t.replaceAll("/etc/ssl/certs/ca-certificates.crt", "/untrusted.pem"),
    (t) => t.replaceAll("auto_san_validation: true", "auto_san_validation: false"),
    (t) => t.replaceAll("auto_sni: true", "auto_sni: false"),
    (t) =>
      t.replaceAll(
        "http2_protocol_options: {}",
        "http2_protocol_options: {max_concurrent_streams: 1}",
      ),
    (t) => t.replace("enabled: true", "enabled: false"),
    (t) => t.replace("dns_lookup_family: ALL", "dns_lookup_family: V6_ONLY"),
    (t) =>
      t.replaceAll("common_tls_context:", "common_tls_context:\n            max_session_keys: 0"),
    (t) => t.replaceAll("common_tls_context:", "max_session_keys: 10\n        common_tls_context:"),
    (t) => `${t}\nstatic_resources: {}\n`,
  ];
  for (const ch of drifts) {
    const { map, expected } = envoyFx();
    map.data["envoy.yaml"] = ch(map.data["envoy.yaml"]);
    expect(() => overlay(map, expected)).toThrow();
  }

  const { map, expected } = envoyFx();
  for (const name of ["egress_forward_proxy", "extra-tls-cluster"]) {
    const bad = structuredClone(expected);
    const c = structuredClone(bad.static_resources.clusters[0]);
    if (!c) throw new Error("fixture");
    c.name = name;
    bad.static_resources.clusters.push(c);
    expect(() => overlay({ ...map, data: { "envoy.yaml": stringify(bad) } }, expected)).toThrow();
  }
  const nested = structuredClone(expected);
  for (const c of nested.static_resources.clusters)
    Object.assign(c.transport_socket.typed_config.common_tls_context, { max_session_keys: 0 });
  expect(() => overlay({ ...map, data: { "envoy.yaml": stringify(nested) } }, expected)).toThrow(
    "drift",
  );
  expect(() => overlay({ ...map, data: {} }, expected)).toThrow();
  expect(() =>
    overlay({ ...map, metadata: { name: "other", namespace: "ate-system" } }, expected),
  ).toThrow();

  const patched = parseEnvoy(overlay(map, expected).data["envoy.yaml"] ?? "") as typeof expected;
  const dump = { configs: patched.static_resources.clusters.map((cluster) => ({ cluster })) };
  expect(verifyLive(dump, expected)).toEqual(["egress_forward_proxy", "egress_forward_proxy_grpc"]);
  expect(() => verifyLive({ configs: dump.configs.slice(0, 1) }, expected)).toThrow();
  expect(() =>
    verifyLive(
      { configs: expected.static_resources.clusters.map((cluster) => ({ cluster })) },
      expected,
    ),
  ).toThrow();
  expect(() =>
    verifyLive(
      JSON.parse(JSON.stringify(dump).replaceAll('"auto_sni":true', '"auto_sni":false')),
      expected,
    ),
  ).toThrow();

  let current = structuredClone(map);
  const events: string[][] = [];
  let verified = 0;
  const ports = {
    upstream: async () => map.data,
    run: async (args: string[], stdin?: string) => {
      events.push(args);
      const act = args.slice(7);
      if (act[0] === "get" && act[1] === "configmap") return JSON.stringify(current);
      if (act[0] === "replace") {
        const val = JSON.parse(stdin ?? "null");
        expect(val.metadata).toEqual(map.metadata);
        current = val;
        return "replaced";
      }
      if (act[0] === "get" && act[1] === "deployment")
        return JSON.stringify({
          metadata: { name: "atenet-egress", uid: "deployment-uid", resourceVersion: "56" },
        });
      if (act[0] === "patch") {
        expect(JSON.parse(act.at(-1) ?? "null").metadata).toEqual({
          uid: "deployment-uid",
          resourceVersion: "56",
        });
        return "patched";
      }
      if (act[0] === "rollout") return "rolled out";
      throw new Error(`Unexpected ${JSON.stringify(args)}`);
    },
    live: async (k: string[], boot: Record<string, unknown>, port: string) => {
      expect(k).toContain("explicit-context");
      expect(k).toContain("--kubeconfig");
      expect([port, boot]).toEqual(["18195", expected]);
      verified++;
      return { verifiedReadyPods: ["egress-pod"], tlsSessionResumption: false };
    },
  };
  const apply = (enabled: boolean) =>
    applySubstrateEgress(
      "source",
      "/owned/kubeconfig",
      "explicit-context",
      "18195",
      enabled,
      ports,
    );
  await expect(apply(false)).rejects.toThrow("not applied");
  expect(events.some((e) => e.includes("replace"))).toBe(false);
  await apply(true);
  await apply(true);
  expect([
    events.filter((e) => e.includes("replace")).length,
    events.filter((e) => e.includes("rollout")).length,
  ]).toEqual([1, 2]);
  current = structuredClone(map);
  await apply(true);
  await apply(false);
  expect([events.filter((e) => e.includes("replace")).length, verified]).toEqual([2, 4]);
  current.data["envoy.yaml"] = current.data["envoy.yaml"].replaceAll(
    "auto_sni: true",
    "auto_sni: false",
  );
  const n = events.length;
  await expect(apply(true)).rejects.toThrow("drift");
  expect(events.slice(n).every((e) => e.includes("get"))).toBe(true);
});
