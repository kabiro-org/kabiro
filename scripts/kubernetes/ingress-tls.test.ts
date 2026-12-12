import { afterEach, beforeEach, expect, test } from "bun:test";
import { createPrivateKey, X509Certificate } from "node:crypto";
import {
  access,
  chmod,
  link,
  lstat,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { connect, createServer } from "node:tls";
import { runCommand, runEnvironmentCommand } from "#runtime-kubernetes/command";
import { serviceAccountConfiguration } from "#runtime-kubernetes/kubernetes-api";
import { renewIngressTLS } from "./ingress-tls";

const hosts = ["*.runtime.kabiro.example", "git.example", "kabiro.example"];
const dnsHosts = hosts.map((h) => `DNS:${h}`);
const day = 86_400_000;
const envKeys = [
  "KUBERNETES_SERVICE_HOST",
  "KUBERNETES_SERVICE_PORT",
  "KUBECONFIG",
  "KABIRO_KUBERNETES_CONTEXT",
] as const;
const b64 = (s: string) => Buffer.from(s).toString("base64");
const unb64 = (s: string) => Buffer.from(s, "base64").toString();
const x509 = (enc: string) => new X509Certificate(Buffer.from(enc, "base64"));
const modeOf = async (p: string, mask = 0o777) => (await stat(p)).mode & mask;
const split = (s: string) => s.split(" ");
const flags = (obj: Record<string, string | number>) =>
  Object.entries(obj).flatMap(([k, v]) => [k, String(v)]);
const ecArgs = split(
  "-newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -pkeyopt ec_param_enc:named_curve -nodes -sha256",
);
const cmdOpts = { timeoutMS: 5_000, outputBytes: 1024 * 1024 };

let savedEnv: Record<string, string | undefined>;
const fixtures: string[] = [];
beforeEach(() => {
  savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  process.env["KUBERNETES_SERVICE_HOST"] = "10.43.0.1";
  process.env["KUBERNETES_SERVICE_PORT"] = "443";
  process.env["KUBECONFIG"] = "/operator/config-must-not-be-used";
  process.env["KABIRO_KUBERNETES_CONTEXT"] = "operator-must-not-be-used";
});
afterEach(async () => {
  for (const k of envKeys) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await Promise.all(fixtures.splice(0).map((p) => rm(p, { recursive: true, force: true })));
});

async function openssl(args: readonly string[], input?: string) {
  const res = await runCommand(["openssl", ...args], input, cmdOpts);
  if (res.exitCode !== 0) throw new Error("OpenSSL test fixture failed");
  return res;
}

type Authority = { certFile: string; keyFile: string; cert: string; key: string };

async function fixture() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "kabiro-ingress-fixture-")));
  fixtures.push(directory);
  let seq = 0;
  const write = async (name: string, val: string) => {
    const p = join(directory, name);
    await writeFile(p, val, { mode: 0o600, flag: "wx" });
    return p;
  };
  const signX509 = (
    csr: string,
    signer: Authority,
    id: number,
    days: number,
    ext: string,
    sec: string,
    out: string,
  ) =>
    openssl([
      "x509",
      "-req",
      "-sha256",
      ...flags({
        "-in": csr,
        "-CA": signer.certFile,
        "-CAkey": signer.keyFile,
        "-set_serial": id,
        "-days": days,
        "-extfile": ext,
        "-extensions": sec,
        "-out": out,
      }),
    ]);

  async function root(
    days = 400,
    opts: { ca?: boolean; signer?: Authority } = {},
  ): Promise<Authority> {
    const id = ++seq;
    const caFlag = opts.ca === false ? "FALSE" : "TRUE";
    const cfg = await write(
      `${id}-root.cnf`,
      `[req]\nprompt = no\ndistinguished_name = dn\nx509_extensions = root\n[dn]\nCN = Kabiro test root ${id}\n[root]\nbasicConstraints = critical,CA:${caFlag}\nkeyUsage = critical,keyCertSign,cRLSign\n`,
    );
    const keyFile = await write(`${id}-root.key`, "");
    const certFile = join(directory, `${id}-root.crt`);
    await openssl([
      "req",
      "-x509",
      ...ecArgs,
      ...flags({ "-config": cfg, "-days": days, "-keyout": keyFile, "-out": certFile }),
    ]);
    if (opts.signer) {
      const csr = join(directory, `${id}-root.csr`);
      await openssl([
        "x509",
        "-x509toreq",
        ...flags({ "-in": certFile, "-signkey": keyFile, "-out": csr }),
      ]);
      await signX509(csr, opts.signer, id, days, cfg, "root", certFile);
    }
    return {
      certFile,
      keyFile,
      cert: await readFile(certFile, "utf8"),
      key: await readFile(keyFile, "utf8"),
    };
  }

  const ca = await root();
  async function leaf(
    days: number,
    opts: { signer?: Authority; sans?: string[]; ca?: boolean; noSAN?: boolean } = {},
  ) {
    const id = ++seq;
    const reqCfg = await write(
      `${id}-req.cnf`,
      "[req]\nprompt = no\ndistinguished_name = dn\n[dn]\nCN = kabiro.example\n",
    );
    const san = opts.noSAN ? "" : `subjectAltName = ${(opts.sans ?? dnsHosts).join(",")}\n`;
    const extCfg = await write(
      `${id}-leaf.cnf`,
      `[leaf]\nbasicConstraints = critical,CA:${opts.ca ? "TRUE" : "FALSE"}\nkeyUsage = critical,digitalSignature${opts.ca ? ",keyCertSign" : ""}\nextendedKeyUsage = serverAuth\n${san}`,
    );
    const keyFile = await write(`${id}-leaf.key`, "");
    const csr = join(directory, `${id}-leaf.csr`);
    const certFile = join(directory, `${id}-leaf.crt`);
    await openssl([
      "req",
      "-new",
      ...ecArgs,
      ...flags({ "-config": reqCfg, "-keyout": keyFile, "-out": csr }),
    ]);
    await signX509(csr, opts.signer ?? ca, id, days, extCfg, "leaf", certFile);
    return { cert: await readFile(certFile, "utf8"), key: await readFile(keyFile, "utf8") };
  }

  const initial = await leaf(20);
  const secret = {
    apiVersion: "v1",
    kind: "Secret",
    type: "kubernetes.io/tls",
    metadata: {
      name: "kabiro-ingress-tls",
      namespace: "kabiro",
      uid: String(crypto.randomUUID()),
      resourceVersion: "17",
      labels: {
        "app.kubernetes.io/name": "kabiro",
        "app.kubernetes.io/instance": "kabiro",
        "app.kubernetes.io/component": "ingress-tls",
      } as Record<string, string>,
      annotations: {
        "kabiro.dev/tls-hosts": JSON.stringify(hosts),
        "helm.sh/resource-policy": "keep",
      } as Record<string, string>,
    },
    data: {
      "ca.crt": b64(ca.cert),
      "tls.crt": b64(initial.cert),
      "tls.key": b64(initial.key),
      unrelated: b64("must remain"),
    },
  };
  const calls: { args: string[]; input: string | undefined }[] = [];
  const privateDirs = new Set<string>();
  const behavior = {
    getFails: false,
    getBody: undefined as string | undefined,
    opensslFails: undefined as string | undefined,
    beforePatch: (() => {}) as () => void | Promise<void>,
    patchFails: false,
    losePatchResponse: false,
  };
  async function execute(args: readonly string[], input?: string) {
    calls.push({ args: [...args], input });
    if (args[0] === "openssl") {
      const keyIdx = args.indexOf("-keyout");
      if (keyIdx >= 0) expect(await modeOf(args[keyIdx + 1] as string)).toBe(0o600);
      if (behavior.opensslFails === args[1])
        return { stdout: "", stderr: "private OpenSSL diagnostics", exitCode: 1 };
      return openssl(args.slice(1), input);
    }
    expect(args[0]).toBe("kubectl");
    const cfg = args[2] as string;
    privateDirs.add(dirname(cfg));
    expect(await modeOf(dirname(cfg))).toBe(0o700);
    expect(await modeOf(cfg)).toBe(0o600);
    expect(JSON.parse(await readFile(cfg, "utf8"))).toEqual(serviceAccountConfiguration());
    const baseArgs = split("--context kabiro --request-timeout=10s --namespace kabiro");
    expect(args.slice(0, 8)).toEqual(["kubectl", "--kubeconfig", cfg, ...baseArgs]);
    if (args[8] === "get") {
      expect(args.slice(8)).toEqual(split("get secret kabiro-ingress-tls -o json"));
      return behavior.getFails
        ? { stdout: "", stderr: "private Secret diagnostics", exitCode: 1 }
        : { stdout: behavior.getBody ?? JSON.stringify(secret), stderr: "", exitCode: 0 };
    }
    const patchFile = join(dirname(cfg), "patch.json");
    const expPatch = [
      "patch",
      "secret",
      secret.metadata.name,
      "--type=json",
      `--patch-file=${patchFile}`,
      "-o",
      "name",
    ];
    expect(args.slice(8)).toEqual(expPatch);
    expect(input).toBeUndefined();
    for (const n of ["ca.key", "tls.key", "patch.json"])
      expect(await modeOf(join(dirname(cfg), n))).toBe(0o600);
    const patch = JSON.parse(await readFile(patchFile, "utf8")) as {
      op: string;
      path: string;
      value: string;
    }[];
    const expOps = split(
      "test:/metadata/uid test:/metadata/resourceVersion replace:/data/tls.crt replace:/data/tls.key",
    );
    expect(patch.map(({ op, path }) => `${op}:${path}`)).toEqual(expOps);
    await behavior.beforePatch();
    if (
      behavior.patchFails ||
      patch[0]?.value !== secret.metadata.uid ||
      patch[1]?.value !== secret.metadata.resourceVersion
    )
      return { stdout: "", stderr: "private conflicting Secret body", exitCode: 1 };
    secret.data["tls.crt"] = patch[2]?.value as string;
    secret.data["tls.key"] = patch[3]?.value as string;
    secret.metadata.resourceVersion = "18";
    if (behavior.losePatchResponse) throw new Error("private lost Secret response");
    return { stdout: `secret/${secret.metadata.name}`, stderr: "", exitCode: 0 };
  }
  const options = {
    namespace: "kabiro",
    release: "kabiro",
    secretName: secret.metadata.name,
    hosts: [...hosts],
    caFile: ca.certFile,
    caKeyFile: ca.keyFile,
    execute,
  };
  const useLeaf = (next: { cert: string; key: string }) => {
    secret.data["tls.crt"] = b64(next.cert);
    secret.data["tls.key"] = b64(next.key);
  };
  const verbCalls = (verb: string) => calls.filter(({ args }) => args[8] === verb);
  async function cleaned() {
    expect(privateDirs.size).toBeGreaterThan(0);
    for (const p of privateDirs) await expect(access(p)).rejects.toThrow();
  }
  return {
    directory,
    ca,
    root,
    leaf,
    secret,
    options,
    execute,
    calls,
    verbCalls,
    behavior,
    useLeaf,
    cleaned,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const renew = (f: Fixture, extra: Record<string, unknown> = {}) =>
  renewIngressTLS({ ...f.options, ...extra });
async function expectRejectsOnce(f: Fixture, msg: string, extra: Record<string, unknown> = {}) {
  await expect(renew(f, extra)).rejects.toThrow(msg);
  expect(f.calls).toHaveLength(1);
  await f.cleaned();
}

function delayedSigning(f: Fixture, started = Date.now()) {
  return async (args: readonly string[], input?: string) => {
    if (args[0] !== "openssl" || args[1] !== "x509") return f.execute(args, input);
    await Bun.sleep(1_100);
    const result = await f.execute(args, input);
    const path = args[args.indexOf("-out") + 1] as string;
    const cert = new X509Certificate(await readFile(path));
    const rootCert = new X509Certificate(f.ca.cert);
    expect(Date.parse(cert.validFrom)).toBeGreaterThan(started);
    expect(Date.parse(cert.validFrom)).toBeLessThanOrEqual(Date.now());
    expect(cert.ca).toBe(false);
    expect(cert.verify(rootCert.publicKey)).toBe(true);
    expect(cert.checkIssued(rootCert)).toBe(true);
    expect(
      cert.checkPrivateKey(createPrivateKey(await readFile(join(dirname(path), "tls.key")))),
    ).toBe(true);
    expect(cert.subjectAltName).toBe(dnsHosts.join(", "));
    return result;
  };
}

async function handshakes(cert: string, key: string, ca: string, wrongCA: string) {
  const server = createServer({ cert, key }, (s) => s.end());
  server.on("tlsClientError", () => {});
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(0, "127.0.0.1", res);
  });
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("TLS test listener unavailable");
    const handshake = (servername: string, trust = ca) =>
      new Promise<void>((res, rej) => {
        const client = connect({
          host: "127.0.0.1",
          port: addr.port,
          servername,
          ca: trust,
          rejectUnauthorized: true,
        });
        const done = (err?: Error) => {
          clearTimeout(timer);
          client.destroy();
          if (err) rej(err);
          else res();
        };
        const timer = setTimeout(() => done(new Error("TLS test handshake timed out")), 2_000);
        client.once("secureConnect", () =>
          done(client.authorized ? undefined : new Error("not authorized")),
        );
        client.once("error", done);
      });
    for (const h of ["kabiro.example", "git.example", "app.runtime.kabiro.example"])
      await handshake(h);
    await expect(handshake("wrong.example")).rejects.toThrow();
    await expect(handshake("nested.app.runtime.kabiro.example")).rejects.toThrow();
    await expect(handshake("kabiro.example", wrongCA)).rejects.toThrow();
  } finally {
    await new Promise<void>((res, rej) => server.close((err?: Error) => (err ? rej(err) : res())));
  }
}

test("real kubectl local patch reads the module-produced private patch through runCommand", async () => {
  const f = await fixture();
  const source = join(f.directory, "observed-secret.json");
  await writeFile(source, JSON.stringify(f.secret), { mode: 0o600, flag: "wx" });
  const orig = structuredClone(f.secret);
  let patched: typeof f.secret | undefined;
  let patchCalls = 0;
  const result = await renew(f, {
    execute: async (args: readonly string[], input?: string) => {
      if (args[0] !== "kubectl" || args[8] !== "patch") return f.execute(args, input);
      patchCalls++;
      const patchFile = args.find((a) => a.startsWith("--patch-file="));
      if (!patchFile) throw new Error("Missing module patch file");
      const p = patchFile.slice("--patch-file=".length);
      expect(p).toBe(join(dirname(args[2] as string), "patch.json"));
      expect(await modeOf(p)).toBe(0o600);
      expect(input).toBeUndefined();
      const cmd = [
        ...args.slice(0, 8),
        "patch",
        "--local",
        "-f",
        source,
        "--type=json",
        patchFile,
        "-o",
        "json",
      ];
      const observed = await runCommand(cmd, input, cmdOpts);
      expect(observed.exitCode).toBe(0);
      patched = JSON.parse(observed.stdout) as typeof f.secret;
      return { ...observed, stdout: `secret/${f.secret.metadata.name}` };
    },
  });
  expect(result.status).toBe("renewed");
  expect(patchCalls).toBe(1);
  if (!patched) throw new Error("The real local patch did not return a Secret");
  expect(patched.data["ca.crt"] === orig.data["ca.crt"]).toBe(true);
  expect(patched.data["tls.crt"] !== orig.data["tls.crt"]).toBe(true);
  expect(patched.data["tls.key"] !== orig.data["tls.key"]).toBe(true);
  expect(patched.data.unrelated).toBe(orig.data.unrelated);
  expect(patched.metadata).toEqual(orig.metadata);
  const leaf = x509(patched.data["tls.crt"]);
  expect(leaf.fingerprint256).toBe(result.fingerprint256);
  expect(
    leaf.checkPrivateKey(createPrivateKey(Buffer.from(patched.data["tls.key"], "base64"))),
  ).toBe(true);
  expect(leaf.verify(new X509Certificate(f.ca.cert).publicKey)).toBe(true);
  expect(await modeOf(source)).toBe(0o600);
  await f.cleaned();
});

test("renews a real 90-day EC leaf under the fixed CA and rejects wrong trust/hosts over TLS", async () => {
  const f = await fixture();
  const retained = structuredClone(f.secret);
  const other = await f.root();
  const result = await renew(f, {
    hosts: ["git.example", "kabiro.example", hosts[0], "kabiro.example"],
  });
  expect(result.status).toBe("renewed");
  expect(f.calls.map(({ args }) => args[0])).toEqual(["kubectl", "openssl", "openssl", "kubectl"]);
  const [cert, key] = [unb64(f.secret.data["tls.crt"]), unb64(f.secret.data["tls.key"])];
  const leaf = new X509Certificate(cert);
  expect(leaf.fingerprint256).toBe(result.fingerprint256);
  expect(new Date(leaf.validTo).toISOString()).toBe(result.expiresAt);
  expect(Date.parse(leaf.validTo) - Date.parse(leaf.validFrom)).toBe(90 * day);
  expect(leaf.ca).toBe(false);
  expect(leaf.publicKey.asymmetricKeyType).toBe("ec");
  expect(leaf.publicKey.asymmetricKeyDetails?.namedCurve).toBe("prime256v1");
  expect(leaf.checkPrivateKey(createPrivateKey(key))).toBe(true);
  expect(leaf.verify(new X509Certificate(f.ca.cert).publicKey)).toBe(true);
  expect(leaf.serialNumber).toMatch(/^[89A-F][0-9A-F]{31}$/);
  expect(leaf.subjectAltName).toBe(dnsHosts.join(", "));
  expect(leaf.keyUsage).toEqual(["1.3.6.1.5.5.7.3.1"]);
  const text = (await openssl(["x509", "-text", "-noout"], cert)).stdout;
  for (const s of [
    "X509v3 Basic Constraints: critical",
    "CA:FALSE",
    "X509v3 Key Usage: critical",
    "Digital Signature",
  ])
    expect(text).toContain(s);
  expect(text).not.toContain("Key Encipherment");
  expect(text).toMatch(/Signature Algorithm: ecdsa-with-SHA256/);
  expect(f.secret.data["tls.crt"] !== retained.data["tls.crt"]).toBe(true);
  expect(f.secret.data["tls.key"] !== retained.data["tls.key"]).toBe(true);
  expect(f.secret.data["ca.crt"] === retained.data["ca.crt"]).toBe(true);
  expect(f.secret.data.unrelated).toBe(retained.data.unrelated);
  expect(f.secret.metadata.labels).toEqual(retained.metadata.labels);
  expect(f.secret.metadata.annotations).toEqual(retained.metadata.annotations);
  expect((await readFile(f.ca.certFile, "utf8")) === f.ca.cert).toBe(true);
  expect((await readFile(f.ca.keyFile, "utf8")) === f.ca.key).toBe(true);
  expect(Object.keys(result).sort()).toEqual(["expiresAt", "fingerprint256", "status"]);
  await f.cleaned();
  await handshakes(cert, key, f.ca.cert, other.cert);
});

test("renewal timing: signing completion, future leaf, current no-op, annotation order, 30-day boundary, and expired leaf", async () => {
  const f1 = await fixture();
  const ca1 = f1.secret.data["ca.crt"];
  expect((await renew(f1, { execute: delayedSigning(f1) })).status).toBe("renewed");
  expect(f1.secret.data["ca.crt"]).toBe(ca1);
  expect(f1.verbCalls("get")).toHaveLength(1);
  expect(f1.verbCalls("patch")).toHaveLength(1);
  await f1.cleaned();

  const f2 = await fixture();
  const now2 = new Date(x509(f2.secret.data["tls.crt"]).validFrom);
  const ret2 = { ...f2.secret.data };
  await expect(
    renew(f2, { now: now2, execute: delayedSigning(f2, now2.getTime()) }),
  ).rejects.toThrow("without a future start date");
  expect(f2.secret.data).toEqual(ret2);
  expect(f2.verbCalls("get")).toHaveLength(1);
  expect(f2.verbCalls("patch")).toHaveLength(0);
  await f2.cleaned();

  const f3 = await fixture();
  f3.useLeaf(await f3.leaf(90));
  const snap3 = JSON.stringify(f3.secret);
  expect((await renew(f3)).status).toBe("current");
  expect(f3.calls).toHaveLength(1);
  expect(JSON.stringify(f3.secret)).toBe(snap3);
  expect(process.env["KUBECONFIG"]).toBe("/operator/config-must-not-be-used");
  expect(process.env["KABIRO_KUBERNETES_CONTEXT"]).toBe("operator-must-not-be-used");
  const reordered = ["kabiro.example", "git.example", "*.runtime.kabiro.example"];
  f3.secret.metadata.annotations["kabiro.dev/tls-hosts"] = JSON.stringify(reordered, null, 2);
  expect((await renew(f3)).status).toBe("current");
  await f3.cleaned();

  const f4 = await fixture();
  f4.useLeaf(await f4.leaf(31));
  const boundary = Date.parse(x509(f4.secret.data["tls.crt"]).validTo) - 30 * day;
  expect((await renew(f4, { now: new Date(boundary - 1) })).status).toBe("current");
  expect((await renew(f4, { now: new Date(boundary) })).status).toBe("renewed");
  expect(f4.verbCalls("get")).toHaveLength(2);
  expect(f4.verbCalls("patch")).toHaveLength(1);
  await f4.cleaned();

  const f5 = await fixture();
  f5.useLeaf(await f5.leaf(1));
  const afterExp = new Date(Date.parse(x509(f5.secret.data["tls.crt"]).validTo) + day);
  expect((await renew(f5, { now: afterExp })).status).toBe("renewed");
  expect(f5.verbCalls("patch")).toHaveLength(1);
  await f5.cleaned();
});

test.each<[string, (f: Fixture) => void]>([
  ["type", (f) => (f.secret.type = "Opaque")],
  ["name", (f) => (f.secret.metadata.name = "other")],
  ["namespace", (f) => (f.secret.metadata.namespace = "other")],
  ["uid", (f) => (f.secret.metadata.uid = "")],
  ["resourceVersion", (f) => (f.secret.metadata.resourceVersion = "")],
  ["app.kubernetes.io/name", (f) => (f.secret.metadata.labels["app.kubernetes.io/name"] = "other")],
  [
    "app.kubernetes.io/instance",
    (f) => (f.secret.metadata.labels["app.kubernetes.io/instance"] = "other"),
  ],
  [
    "app.kubernetes.io/component",
    (f) => (f.secret.metadata.labels["app.kubernetes.io/component"] = "other"),
  ],
  ["hosts missing", (f) => delete f.secret.metadata.annotations["kabiro.dev/tls-hosts"]],
  ["hosts malformed", (f) => (f.secret.metadata.annotations["kabiro.dev/tls-hosts"] = "{invalid")],
  [
    "hosts duplicate",
    (f) =>
      (f.secret.metadata.annotations["kabiro.dev/tls-hosts"] = JSON.stringify([
        ...hosts,
        hosts[0],
      ])),
  ],
])("refuses a Secret with wrong ownership: %s", async (_name, mutate) => {
  const f = await fixture();
  mutate(f);
  await expectRejectsOnce(f, "ownership");
});

test("rejects unsafe input hosts and installation identities before Kubernetes or OpenSSL", async () => {
  const calls: string[][] = [];
  const base = {
    namespace: "kabiro",
    release: "kabiro",
    secretName: "kabiro-ingress-tls",
    hosts,
    execute: async (args: readonly string[]) => {
      calls.push([...args]);
      throw new Error("must not execute");
    },
  };
  const badHosts = [
    ...split(
      "https://kabiro.example kabiro.example,other.example kabiro.example. Kabiro.example bad_name.example -bad.example bad-.example a..example * *.*.example a*.example a.*.example 127.0.0.1 ::1",
    ),
    "kabiro.example\nDNS.2=other.example",
    "kabiro.example\0",
    `${"a".repeat(64)}.example`,
    Array(5).fill("a".repeat(60)).join("."),
  ];
  await expect(renewIngressTLS({ ...base, hosts: [] })).rejects.toThrow("DNS hosts");
  for (const h of badHosts)
    await expect(renewIngressTLS({ ...base, hosts: [h] })).rejects.toThrow("DNS hosts");
  const badIds: Array<[string, string]> = [
    ["namespace", "--all-namespaces"],
    ["namespace", "kabiro.other"],
    ["release", "kabiro\nother"],
    ["release", "x".repeat(54)],
    ["secretName", "kabiro/other"],
  ];
  for (const [k, v] of badIds)
    await expect(renewIngressTLS({ ...base, [k]: v })).rejects.toThrow("exact Namespace");
  expect(calls).toHaveLength(0);
});

test.each(
  split(
    "mounted-key secret-root leaf-key leaf-signer root-non-ca root-not-self root-expired root-short leaf-future leaf-ca leaf-chain bad-root bad-leaf bad-b64",
  ),
)("refuses invalid retained TLS material: %s", async (failure) => {
  const f = await fixture();
  const other = await f.root();
  let now: Date | undefined;
  let msg = "";
  if (failure === "mounted-key") f.options.caKeyFile = other.keyFile;
  else if (failure === "secret-root") f.secret.data["ca.crt"] = b64(other.cert);
  else if (failure === "leaf-key") f.secret.data["tls.key"] = b64(other.key);
  else if (failure === "leaf-signer") f.useLeaf(await f.leaf(20, { signer: other }));
  else if (failure === "root-non-ca" || failure === "root-not-self") {
    const inv = await f.root(400, failure === "root-non-ca" ? { ca: false } : { signer: other });
    Object.assign(f.options, { caFile: inv.certFile, caKeyFile: inv.keyFile });
    f.secret.data["ca.crt"] = b64(inv.cert);
  } else if (failure === "root-expired")
    now = new Date(Date.parse(new X509Certificate(f.ca.cert).validTo));
  else if (failure === "root-short") {
    const shortCA = await f.root(99);
    Object.assign(f.options, { caFile: shortCA.certFile, caKeyFile: shortCA.keyFile });
    f.secret.data["ca.crt"] = b64(shortCA.cert);
    f.useLeaf(await f.leaf(20, { signer: shortCA }));
    msg = "less than 100 days";
  } else if (failure === "leaf-future")
    now = new Date(Date.parse(x509(f.secret.data["tls.crt"]).validFrom) - 1);
  else if (failure === "leaf-ca") f.useLeaf(await f.leaf(20, { ca: true }));
  else if (failure === "leaf-chain")
    f.secret.data["tls.crt"] = b64(unb64(f.secret.data["tls.crt"]) + f.ca.cert);
  else if (failure === "bad-root") await writeFile(f.ca.certFile, "not a certificate");
  else if (failure === "bad-leaf") f.secret.data["tls.crt"] = b64("invalid");
  else f.secret.data["tls.key"] = "not base64";
  await expectRejectsOnce(f, msg, now ? { now } : {});
});

test.each<[{ sans?: string[]; noSAN?: boolean }]>([
  [{ sans: ["DNS:kabiro.example", "DNS:git.example"] }],
  [{ sans: [...dnsHosts, "DNS:other.example"] }],
  [{ sans: [...dnsHosts, "DNS:kabiro.example"] }],
  [{ sans: [...dnsHosts, "IP:127.0.0.1"] }],
  [{ sans: [...dnsHosts, "URI:https://kabiro.example"] }],
  [{ sans: ["DNS:*.*.kabiro.example", "DNS:kabiro.example", "DNS:git.example"] }],
  [
    {
      sans: [
        "DNS:*.runtime.kabiro.example",
        "DNS:kabiro.example",
        "DNS:git.example, DNS:injected.example",
      ],
    },
  ],
  [{ noSAN: true }],
])("rejects bad SANs or CN-only fallback: %j", async (opts) => {
  const f = await fixture();
  f.useLeaf(await f.leaf(20, opts));
  await expectRejectsOnce(f, "exact DNS hosts");
});

test("backup identity persists private identity before renewal, preserves initial leaf, and restores expired leaf under fixed CA", async () => {
  const f = await fixture();
  const stateDir = join(f.directory, "state");
  const path = join(stateDir, "identity.json");
  const initial = { ...f.secret.data };
  let witnessed = false;
  f.behavior.beforePatch = async () => {
    const saved = JSON.parse(await readFile(path, "utf8"));
    expect(saved["tls.crt"]).toBe(initial["tls.crt"]);
    expect(saved["tls.key"]).toBe(initial["tls.key"]);
    witnessed = true;
  };
  expect((await renew(f, { stateDirectory: stateDir })).status).toBe("renewed");
  expect(witnessed).toBe(true);
  expect((await lstat(stateDir)).mode & 0o7777).toBe(0o700);
  expect((await lstat(path)).mode & 0o7777).toBe(0o600);
  expect((await lstat(path)).uid === process.getuid?.()).toBe(true);
  expect(await readdir(stateDir)).toEqual(["identity.json"]);
  const orig = await readFile(path, "utf8");
  const saved = JSON.parse(orig);
  expect(Object.keys(saved).sort()).toEqual(
    split("ca.crt ca.key hosts namespace release schema secretName tls.crt tls.key"),
  );
  expect(saved).toMatchObject({
    schema: 1,
    namespace: "kabiro",
    release: "kabiro",
    secretName: "kabiro-ingress-tls",
    hosts,
  });
  expect(unb64(saved["ca.crt"]) === f.ca.cert).toBe(true);
  expect(unb64(saved["ca.key"]) === f.ca.key).toBe(true);
  expect((await renew(f, { stateDirectory: stateDir })).status).toBe("current");
  expect(await readFile(path, "utf8")).toBe(orig);
  await f.cleaned();

  const f2 = await fixture();
  const state2 = join(f2.directory, "state");
  const path2 = join(state2, "identity.json");
  f2.useLeaf(await f2.leaf(31));
  const cert2 = x509(f2.secret.data["tls.crt"]);
  expect((await renew(f2, { stateDirectory: state2 })).status).toBe("current");
  const orig2 = await readFile(path2, "utf8");
  const saved2 = JSON.parse(orig2);
  await writeFile(f2.ca.certFile, Buffer.from(saved2["ca.crt"], "base64"));
  await writeFile(f2.ca.keyFile, Buffer.from(saved2["ca.key"], "base64"));
  Object.assign(f2.secret.data, {
    "ca.crt": saved2["ca.crt"],
    "tls.crt": saved2["tls.crt"],
    "tls.key": saved2["tls.key"],
  });
  expect(
    (await renew(f2, { stateDirectory: state2, now: new Date(Date.parse(cert2.validTo) + day) }))
      .status,
  ).toBe("renewed");
  expect(await readFile(path2, "utf8")).toBe(orig2);
  expect(x509(f2.secret.data["tls.crt"]).verify(new X509Certificate(f2.ca.cert).publicKey)).toBe(
    true,
  );
  await f2.cleaned();
});

test.each(
  split("different-CA changed-hosts namespace release secretName schema ca.key invalid-JSON"),
)("retained backup identity refuses %s", async (mode) => {
  const f = await fixture();
  const stateDirectory = join(f.directory, "state");
  const path = join(stateDirectory, "identity.json");
  f.useLeaf(await f.leaf(90));
  await renew(f, { stateDirectory });
  let expectedFile = await readFile(path, "utf8");
  let extra: Record<string, unknown> = {};
  if (mode === "different-CA") {
    const other = await f.root();
    f.secret.data["ca.crt"] = b64(other.cert);
    f.useLeaf(await f.leaf(90, { signer: other }));
    extra = { caFile: other.certFile, caKeyFile: other.keyFile };
  } else if (mode === "changed-hosts") {
    const changed = ["kabiro.example", "other.example"];
    f.secret.metadata.annotations["kabiro.dev/tls-hosts"] = JSON.stringify(changed);
    f.useLeaf(await f.leaf(90, { sans: changed.map((h) => `DNS:${h}`) }));
    extra = { hosts: changed };
  } else {
    const saved = JSON.parse(expectedFile);
    saved[mode] = mode === "schema" ? 2 : "other";
    expectedFile = mode === "invalid-JSON" ? "{private backup contents" : JSON.stringify(saved);
    await writeFile(path, expectedFile);
  }
  await expect(renew(f, { ...extra, stateDirectory })).rejects.toThrow("backup identity");
  expect(await readFile(path, "utf8")).toBe(expectedFile);
  expect(f.verbCalls("patch")).toHaveLength(0);
  await f.cleaned();
});

test.each(
  split("dir-mode file-mode dir-symlink file-symlink file-hardlink parent-mode parent-symlink"),
)("backup identity rejects unsafe storage: %s", async (failure) => {
  const f = await fixture();
  const stateDir = join(f.directory, "state");
  const path = join(stateDir, "identity.json");
  f.useLeaf(await f.leaf(90));
  await renew(f, { stateDirectory: stateDir });
  let selected = stateDir;
  if (failure === "dir-mode") await chmod(stateDir, 0o750);
  else if (failure === "file-mode") await chmod(path, 0o640);
  else if (failure === "file-hardlink") await link(path, join(f.directory, "linked-identity"));
  else if (failure === "parent-mode") await chmod(f.directory, 0o777);
  else if (failure === "file-symlink") {
    const target = join(f.directory, "identity-target");
    await writeFile(target, await readFile(path), { mode: 0o600 });
    await rm(path);
    await symlink(target, path);
  } else {
    selected = join(f.directory, "linked-state");
    await symlink(failure === "dir-symlink" ? stateDir : f.directory, selected);
    if (failure === "parent-symlink") selected = join(selected, "state");
  }
  await expect(renew(f, { stateDirectory: selected })).rejects.toThrow("backup identity");
  expect(f.verbCalls("patch")).toHaveLength(0);
  await f.cleaned();
});

test.each(["uid", "resourceVersion"] as const)(
  "concurrent %s change fences JSON Patch without retry",
  async (field) => {
    const f = await fixture();
    const retained = { ...f.secret.data };
    f.behavior.beforePatch = () => {
      f.secret.metadata[field] = "replaced";
    };
    await expect(renew(f, { execute: delayedSigning(f) })).rejects.toThrow("not confirmed");
    for (const k of ["tls.crt", "tls.key", "ca.crt"] as const)
      expect(f.secret.data[k]).toBe(retained[k]);
    expect(f.verbCalls("get")).toHaveLength(1);
    expect(f.verbCalls("patch")).toHaveLength(1);
    await f.cleaned();
  },
);

test("lost patch response is not retried; next invocation observes the renewed leaf", async () => {
  const f = await fixture();
  const retainedCA = f.secret.data["ca.crt"];
  f.behavior.losePatchResponse = true;
  await expect(renew(f)).rejects.toThrow("not confirmed");
  expect(f.verbCalls("patch")).toHaveLength(1);
  await f.cleaned();
  const count = f.calls.length;
  const renewed = f.secret.data["tls.crt"];
  expect((await renew(f)).status).toBe("current");
  expect(f.calls.slice(count).map(({ args }) => args[8])).toEqual(["get"]);
  expect(f.secret.data["tls.crt"]).toBe(renewed);
  expect(f.secret.data["ca.crt"]).toBe(retainedCA);
  await f.cleaned();
});

test.each(split("observation malformed-JSON request signing patch"))(
  "temp files removed and diagnostics redacted after %s failure",
  async (failure) => {
    const f = await fixture();
    if (failure === "observation") f.behavior.getFails = true;
    else if (failure === "malformed-JSON") f.behavior.getBody = "{private Secret body";
    else if (failure === "request") f.behavior.opensslFails = "req";
    else if (failure === "signing") f.behavior.opensslFails = "x509";
    else f.behavior.patchFails = true;
    let message = "";
    try {
      await renew(f);
    } catch (e) {
      message = String(e);
    }
    expect(message).toContain("Ingress TLS");
    for (const leaked of ["private", "BEGIN", f.secret.data["tls.key"]])
      expect(message).not.toContain(leaked);
    await f.cleaned();
  },
);

test("missing API address does not fall back, and CLI diagnostics stay bounded and redacted", async () => {
  const f = await fixture();
  delete process.env["KUBERNETES_SERVICE_HOST"];
  const temps = async () =>
    (await readdir(tmpdir())).filter((n) => n.startsWith("kabiro-ingress-tls-"));
  const before = await temps();
  await expect(renew(f)).rejects.toThrow("in-cluster API address");
  expect(f.calls).toHaveLength(0);
  expect(await temps()).toEqual(before);

  const cmd = [process.execPath, "--no-env-file", resolve(import.meta.dir, "ingress-tls.ts")];
  const r1 = await runCommand(cmd, undefined, cmdOpts);
  expect(r1.exitCode).toBe(1);
  expect(r1.stdout).toBe("");
  expect(r1.stderr).toBe(
    "Ingress TLS renewal failed; verify the retained CA, Secret ownership and access: Ingress TLS requires an exact Namespace, Helm release and Secret name\n",
  );
  const env = {
    ...process.env,
    KABIRO_NAMESPACE: "kabiro",
    KABIRO_HELM_RELEASE: "kabiro",
    KABIRO_INGRESS_TLS_SECRET: "kabiro-ingress-tls",
    KABIRO_INGRESS_TLS_HOSTS: "private-configuration-must-not-appear-in-diagnostics",
  };
  const r2 = await runEnvironmentCommand(cmd, env, cmdOpts);
  expect(r2.exitCode).toBe(1);
  expect(r2.stdout).toBe("");
  expect(r2.stderr).toBe(
    "Ingress TLS renewal failed; verify the retained CA, Secret ownership and access\n",
  );
});

test("renews leaf and patches edge Deployment annotation kabiro.dev/tls-rotated-at when edgeDeployment is set", async () => {
  const f = await fixture();
  let edgePatchPayload: Record<string, unknown> | undefined;
  let edgeDeploymentPatched = "";
  const now = new Date();
  const result = await renew(f, {
    edgeDeployment: "kabiro-edge",
    now,
    execute: async (args: readonly string[], input?: string) => {
      if (args[0] === "kubectl" && args[8] === "patch" && args[9] === "deployment") {
        edgeDeploymentPatched = args[10] ?? "";
        const patchArg = args.find((a) => a.startsWith("--patch-file="));
        expect(patchArg).toBeDefined();
        const patchPath = (patchArg ?? "").slice("--patch-file=".length);
        expect(await modeOf(patchPath)).toBe(0o600);
        edgePatchPayload = JSON.parse(await readFile(patchPath, "utf8")) as Record<string, unknown>;
        return { stdout: `deployment.apps/${edgeDeploymentPatched}`, stderr: "", exitCode: 0 };
      }
      return f.execute(args, input);
    },
  });
  expect(result.status).toBe("renewed");
  expect(edgeDeploymentPatched).toBe("kabiro-edge");
  expect(edgePatchPayload).toEqual({
    spec: {
      template: {
        metadata: {
          annotations: {
            "kabiro.dev/tls-rotated-at": now.toISOString(),
          },
        },
      },
    },
  });
  await f.cleaned();

  // Current certificate must NOT trigger an edge Deployment rollout.
  const fCurrent = await fixture();
  fCurrent.useLeaf(await fCurrent.leaf(90));
  let deploymentCalls = 0;
  const currentRes = await renew(fCurrent, {
    edgeDeployment: "kabiro-edge",
    execute: async (args: readonly string[], input?: string) => {
      if (args[0] === "kubectl" && args[8] === "patch" && args[9] === "deployment") {
        deploymentCalls++;
      }
      return fCurrent.execute(args, input);
    },
  });
  expect(currentRes.status).toBe("current");
  expect(deploymentCalls).toBe(0);
  await fCurrent.cleaned();

  // Invalid edgeDeployment name is rejected before any kubectl/openssl call.
  await expect(renew(fCurrent, { edgeDeployment: "bad/edge" })).rejects.toThrow("exact Namespace");
});
